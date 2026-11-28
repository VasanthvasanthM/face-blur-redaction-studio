/**
 * Programmatic landing pages.
 *
 * Four families, each chosen because it answers a question people actually
 * type, and each with genuinely different content to show:
 *
 * - **Tool pages** describe one way of using the editor. Six pages, one per
 *   real capability — not six rewordings of the same one.
 *
 * - **Subject pages** answer "blur faces in a group photo / a crowd / a class
 *   photo". Each carries the arithmetic that decides whether the detector can
 *   find those faces at all: a typical source width, the fraction of it one
 *   face occupies, and what that comes to in model pixels after the image is
 *   letterboxed to 640. When the answer is "too small", the page says so and
 *   recommends drawing boxes by hand instead of promising something the model
 *   cannot deliver.
 *
 * - **Document pages** answer "redact a bank statement / passport scan".
 *   Each lists the fields on that specific document that identify its holder,
 *   and all of them recommend the irreversible style, because a mosaic over
 *   an account number is a puzzle rather than a redaction.
 *
 * - **Platform pages** answer "blur faces for Instagram / LinkedIn". Each
 *   states whether that platform strips metadata on upload — several do not,
 *   and the ones that do only strip it from the copy they serve, which is not
 *   the same as the file never having carried it.
 *
 * Slugs are localized in the Latin-script locales. Hindi and Arabic keep
 * English slugs: a percent-encoded Devanagari or Arabic URL survives neither
 * a paste into a chat nor being read aloud over a call.
 */

import { LOCALES } from './site.config.js';

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export const TOOL_PAGES = Object.freeze([
  'blur', 'pixelate', 'bar', 'screenshot', 'metadata', 'plate',
]);

/**
 * The preset each tool page opens the editor with, as `style:strength`.
 *
 * Read by `app.js` from `body[data-preset]`, so a page that spends six
 * paragraphs recommending a setting opens the tool already in it. The advice
 * and the tool cannot disagree, because there is only one copy of it.
 */
export const TOOL_PRESET = Object.freeze({
  blur: 'blur:0.5',
  pixelate: 'pixelate:0.6',
  bar: 'bar:0.5',
  screenshot: 'bar:0.5',
  metadata: 'bar:0.5',
  plate: 'bar:0.5',
});

const TOOL_SLUGS = Object.freeze({
  blur: {
    en: 'blur-faces', es: 'difuminar-caras', pt: 'desfocar-rostos',
    fr: 'flouter-les-visages', hi: 'blur-faces', id: 'buramkan-wajah', ar: 'blur-faces',
  },
  pixelate: {
    en: 'pixelate-faces', es: 'pixelar-caras', pt: 'pixelar-rostos',
    fr: 'pixeliser-les-visages', hi: 'pixelate-faces', id: 'piksel-wajah', ar: 'pixelate-faces',
  },
  bar: {
    en: 'black-bar-redaction', es: 'barra-negra-censura', pt: 'tarja-preta',
    fr: 'bandeau-noir-caviardage', hi: 'black-bar-redaction', id: 'sensor-kotak-hitam', ar: 'black-bar-redaction',
  },
  screenshot: {
    en: 'redact-screenshot', es: 'censurar-captura-de-pantalla', pt: 'censurar-captura-de-tela',
    fr: 'caviarder-une-capture-ecran', hi: 'redact-screenshot', id: 'sensor-tangkapan-layar', ar: 'redact-screenshot',
  },
  metadata: {
    en: 'remove-exif-gps-data', es: 'eliminar-datos-exif-gps', pt: 'remover-dados-exif-gps',
    fr: 'supprimer-donnees-exif-gps', hi: 'remove-exif-gps-data', id: 'hapus-data-exif-gps', ar: 'remove-exif-gps-data',
  },
  plate: {
    en: 'blur-license-plate', es: 'difuminar-matricula', pt: 'desfocar-placa-de-carro',
    fr: 'flouter-une-plaque-immatriculation', hi: 'blur-license-plate', id: 'buramkan-plat-nomor', ar: 'blur-license-plate',
  },
});

// ---------------------------------------------------------------------------
// Subjects — people and scenes
// ---------------------------------------------------------------------------

/**
 * Per-subject detection arithmetic.
 *
 * `width` is a representative source width in pixels and `faceFraction` the
 * share of that width one face spans. Everything the page states about
 * findability is derived from these two numbers and the model's own geometry,
 * so the advice cannot drift from what the detector actually does.
 */
export const SUBJECTS = Object.freeze({
  'group-photo': { width: 4032, faceFraction: 0.055, threshold: 0.5 },
  'class-photo': { width: 4032, faceFraction: 0.035, threshold: 0.45 },
  'crowd': { width: 6000, faceFraction: 0.012, threshold: 0.4 },
  'protest': { width: 4032, faceFraction: 0.030, threshold: 0.4 },
  'child': { width: 3024, faceFraction: 0.220, threshold: 0.7 },
  'wedding': { width: 5472, faceFraction: 0.070, threshold: 0.5 },
  'travel': { width: 4032, faceFraction: 0.040, threshold: 0.5 },
  'cctv': { width: 1280, faceFraction: 0.060, threshold: 0.4 },
  'street': { width: 4032, faceFraction: 0.045, threshold: 0.45 },
  'party': { width: 4032, faceFraction: 0.090, threshold: 0.55 },
  'team': { width: 4032, faceFraction: 0.065, threshold: 0.55 },
  'school-trip': { width: 4032, faceFraction: 0.045, threshold: 0.45 },
});

export const SUBJECT_PAGES = Object.freeze(Object.keys(SUBJECTS));

const SUBJECT_SLUGS = Object.freeze({
  'group-photo': { en: 'blur-faces-in-group-photo', es: 'difuminar-caras-foto-de-grupo', pt: 'desfocar-rostos-foto-de-grupo', fr: 'flouter-visages-photo-de-groupe', id: 'buramkan-wajah-foto-grup' },
  'class-photo': { en: 'blur-faces-in-class-photo', es: 'difuminar-caras-foto-de-clase', pt: 'desfocar-rostos-foto-de-turma', fr: 'flouter-visages-photo-de-classe', id: 'buramkan-wajah-foto-kelas' },
  'crowd': { en: 'blur-faces-in-crowd-photo', es: 'difuminar-caras-multitud', pt: 'desfocar-rostos-multidao', fr: 'flouter-visages-dans-une-foule', id: 'buramkan-wajah-kerumunan' },
  'protest': { en: 'blur-faces-in-protest-photo', es: 'difuminar-caras-manifestacion', pt: 'desfocar-rostos-protesto', fr: 'flouter-visages-manifestation', id: 'buramkan-wajah-demonstrasi' },
  'child': { en: 'blur-child-face-in-photo', es: 'difuminar-cara-de-nino', pt: 'desfocar-rosto-de-crianca', fr: 'flouter-le-visage-d-un-enfant', id: 'buramkan-wajah-anak' },
  'wedding': { en: 'blur-faces-in-wedding-photo', es: 'difuminar-caras-foto-de-boda', pt: 'desfocar-rostos-foto-de-casamento', fr: 'flouter-visages-photo-de-mariage', id: 'buramkan-wajah-foto-pernikahan' },
  'travel': { en: 'blur-bystanders-in-travel-photo', es: 'difuminar-transeuntes-foto-de-viaje', pt: 'desfocar-pessoas-foto-de-viagem', fr: 'flouter-passants-photo-de-voyage', id: 'buramkan-orang-foto-liburan' },
  'cctv': { en: 'blur-faces-in-cctv-screenshot', es: 'difuminar-caras-camara-seguridad', pt: 'desfocar-rostos-camera-seguranca', fr: 'flouter-visages-videosurveillance', id: 'buramkan-wajah-rekaman-cctv' },
  'street': { en: 'blur-faces-in-street-photo', es: 'difuminar-caras-foto-callejera', pt: 'desfocar-rostos-foto-de-rua', fr: 'flouter-visages-photo-de-rue', id: 'buramkan-wajah-foto-jalanan' },
  'party': { en: 'blur-faces-in-party-photo', es: 'difuminar-caras-foto-de-fiesta', pt: 'desfocar-rostos-foto-de-festa', fr: 'flouter-visages-photo-de-fete', id: 'buramkan-wajah-foto-pesta' },
  'team': { en: 'blur-faces-in-team-photo', es: 'difuminar-caras-foto-de-equipo', pt: 'desfocar-rostos-foto-de-equipe', fr: 'flouter-visages-photo-d-equipe', id: 'buramkan-wajah-foto-tim' },
  'school-trip': { en: 'blur-faces-in-school-trip-photo', es: 'difuminar-caras-excursion-escolar', pt: 'desfocar-rostos-excursao-escolar', fr: 'flouter-visages-sortie-scolaire', id: 'buramkan-wajah-karyawisata' },
});

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

/**
 * Per-document data.
 *
 * `fields` names the dictionary keys for the identifying fields on that
 * document; `carriesPhoto` decides whether the page also recommends running
 * face detection over a scan. Every one of them recommends `bar`.
 */
export const DOCUMENTS = Object.freeze({
  'bank-statement': { fields: ['account', 'sortCode', 'balance', 'address', 'name'], carriesPhoto: false },
  'passport': { fields: ['docNumber', 'mrz', 'dob', 'name', 'signature'], carriesPhoto: true },
  'drivers-license': { fields: ['docNumber', 'dob', 'address', 'signature', 'name'], carriesPhoto: true },
  'id-card': { fields: ['docNumber', 'dob', 'address', 'name'], carriesPhoto: true },
  'medical-record': { fields: ['patientId', 'dob', 'name', 'address', 'diagnosis'], carriesPhoto: false },
  'invoice': { fields: ['account', 'address', 'name', 'taxId'], carriesPhoto: false },
  'payslip': { fields: ['account', 'salary', 'taxId', 'name', 'address'], carriesPhoto: false },
  'utility-bill': { fields: ['account', 'address', 'name', 'meterNumber'], carriesPhoto: false },
  'lease': { fields: ['address', 'name', 'signature', 'salary'], carriesPhoto: false },
  'tax-return': { fields: ['taxId', 'salary', 'address', 'name'], carriesPhoto: false },
  'resume': { fields: ['address', 'phone', 'email', 'dob'], carriesPhoto: true },
  'insurance': { fields: ['policyNumber', 'dob', 'address', 'name'], carriesPhoto: false },
});

export const DOCUMENT_PAGES = Object.freeze(Object.keys(DOCUMENTS));

const DOCUMENT_SLUGS = Object.freeze({
  'bank-statement': { en: 'redact-bank-statement', es: 'censurar-extracto-bancario', pt: 'censurar-extrato-bancario', fr: 'caviarder-un-releve-bancaire', id: 'sensor-rekening-koran' },
  'passport': { en: 'redact-passport-scan', es: 'censurar-escaneo-de-pasaporte', pt: 'censurar-digitalizacao-de-passaporte', fr: 'caviarder-un-scan-de-passeport', id: 'sensor-pindaian-paspor' },
  'drivers-license': { en: 'redact-drivers-license', es: 'censurar-licencia-de-conducir', pt: 'censurar-carteira-de-motorista', fr: 'caviarder-un-permis-de-conduire', id: 'sensor-sim' },
  'id-card': { en: 'redact-id-card', es: 'censurar-documento-de-identidad', pt: 'censurar-documento-de-identidade', fr: 'caviarder-une-carte-d-identite', id: 'sensor-ktp' },
  'medical-record': { en: 'redact-medical-record', es: 'censurar-historial-medico', pt: 'censurar-prontuario-medico', fr: 'caviarder-un-dossier-medical', id: 'sensor-rekam-medis' },
  'invoice': { en: 'redact-invoice', es: 'censurar-factura', pt: 'censurar-fatura', fr: 'caviarder-une-facture', id: 'sensor-faktur' },
  'payslip': { en: 'redact-payslip', es: 'censurar-nomina', pt: 'censurar-holerite', fr: 'caviarder-une-fiche-de-paie', id: 'sensor-slip-gaji' },
  'utility-bill': { en: 'redact-utility-bill', es: 'censurar-factura-de-servicios', pt: 'censurar-conta-de-consumo', fr: 'caviarder-une-facture-energie', id: 'sensor-tagihan-listrik' },
  'lease': { en: 'redact-lease-agreement', es: 'censurar-contrato-de-alquiler', pt: 'censurar-contrato-de-aluguel', fr: 'caviarder-un-bail', id: 'sensor-perjanjian-sewa' },
  'tax-return': { en: 'redact-tax-return', es: 'censurar-declaracion-de-impuestos', pt: 'censurar-declaracao-de-imposto', fr: 'caviarder-une-declaration-d-impots', id: 'sensor-spt-pajak' },
  'resume': { en: 'redact-resume-cv', es: 'censurar-curriculum', pt: 'censurar-curriculo', fr: 'caviarder-un-cv', id: 'sensor-cv' },
  'insurance': { en: 'redact-insurance-document', es: 'censurar-poliza-de-seguro', pt: 'censurar-apolice-de-seguro', fr: 'caviarder-un-contrat-d-assurance', id: 'sensor-dokumen-asuransi' },
});

// ---------------------------------------------------------------------------
// Platforms
// ---------------------------------------------------------------------------

/**
 * Per-platform facts.
 *
 * `stripsExif` is what the platform does to the copy it *serves*, which is
 * the distinction the pages are careful about: a platform that strips
 * metadata still received the original file carrying it. `maxEdge` is the
 * longest edge it serves, which decides whether exporting at full resolution
 * is worth the bytes.
 */
export const PLATFORMS = Object.freeze({
  instagram: { stripsExif: true, maxEdge: 1440, format: 'jpeg' },
  facebook: { stripsExif: true, maxEdge: 2048, format: 'jpeg' },
  x: { stripsExif: true, maxEdge: 4096, format: 'jpeg' },
  linkedin: { stripsExif: true, maxEdge: 2048, format: 'jpeg' },
  youtube: { stripsExif: true, maxEdge: 1280, format: 'jpeg' },
  tiktok: { stripsExif: true, maxEdge: 1080, format: 'jpeg' },
  reddit: { stripsExif: true, maxEdge: 4096, format: 'png' },
  whatsapp: { stripsExif: true, maxEdge: 1600, format: 'jpeg' },
  blog: { stripsExif: false, maxEdge: 1920, format: 'webp' },
  news: { stripsExif: false, maxEdge: 2400, format: 'jpeg' },
});

export const PLATFORM_PAGES = Object.freeze(Object.keys(PLATFORMS));

const PLATFORM_SLUGS = Object.freeze({
  instagram: { en: 'blur-faces-for-instagram', es: 'difuminar-caras-para-instagram', pt: 'desfocar-rostos-para-instagram', fr: 'flouter-visages-pour-instagram', id: 'buramkan-wajah-untuk-instagram' },
  facebook: { en: 'blur-faces-for-facebook', es: 'difuminar-caras-para-facebook', pt: 'desfocar-rostos-para-facebook', fr: 'flouter-visages-pour-facebook', id: 'buramkan-wajah-untuk-facebook' },
  x: { en: 'blur-faces-for-x-twitter', es: 'difuminar-caras-para-x-twitter', pt: 'desfocar-rostos-para-x-twitter', fr: 'flouter-visages-pour-x-twitter', id: 'buramkan-wajah-untuk-x-twitter' },
  linkedin: { en: 'blur-faces-for-linkedin', es: 'difuminar-caras-para-linkedin', pt: 'desfocar-rostos-para-linkedin', fr: 'flouter-visages-pour-linkedin', id: 'buramkan-wajah-untuk-linkedin' },
  youtube: { en: 'blur-faces-in-youtube-thumbnail', es: 'difuminar-caras-miniatura-youtube', pt: 'desfocar-rostos-miniatura-youtube', fr: 'flouter-visages-miniature-youtube', id: 'buramkan-wajah-thumbnail-youtube' },
  tiktok: { en: 'blur-faces-for-tiktok', es: 'difuminar-caras-para-tiktok', pt: 'desfocar-rostos-para-tiktok', fr: 'flouter-visages-pour-tiktok', id: 'buramkan-wajah-untuk-tiktok' },
  reddit: { en: 'blur-faces-for-reddit', es: 'difuminar-caras-para-reddit', pt: 'desfocar-rostos-para-reddit', fr: 'flouter-visages-pour-reddit', id: 'buramkan-wajah-untuk-reddit' },
  whatsapp: { en: 'blur-faces-for-whatsapp', es: 'difuminar-caras-para-whatsapp', pt: 'desfocar-rostos-para-whatsapp', fr: 'flouter-visages-pour-whatsapp', id: 'buramkan-wajah-untuk-whatsapp' },
  blog: { en: 'blur-faces-for-blog-post', es: 'difuminar-caras-para-un-blog', pt: 'desfocar-rostos-para-blog', fr: 'flouter-visages-pour-un-blog', id: 'buramkan-wajah-untuk-blog' },
  news: { en: 'blur-faces-for-news-article', es: 'difuminar-caras-para-una-noticia', pt: 'desfocar-rostos-para-noticia', fr: 'flouter-visages-pour-un-article', id: 'buramkan-wajah-untuk-berita' },
});

// ---------------------------------------------------------------------------
// Slug resolution
// ---------------------------------------------------------------------------

/**
 * Hindi and Arabic fall back to the English slug by design, not by omission.
 * A slug map missing a Latin locale is a mistake, though, so it is caught
 * rather than silently falling back — that is how a French page ends up
 * quietly living at an English URL.
 */
const FALLBACK_LOCALES = new Set(['hi', 'ar']);

function resolve(map, id, code) {
  const entry = map[id];
  if (!entry) throw new Error(`no slug entry for "${id}"`);
  if (entry[code]) return entry[code];
  if (FALLBACK_LOCALES.has(code)) return entry.en;
  throw new Error(`slug for "${id}" is missing locale "${code}" (only hi and ar may fall back)`);
}

export const toolSlug = (id, code) => resolve(TOOL_SLUGS, id, code);
export const subjectSlug = (id, code) => resolve(SUBJECT_SLUGS, id, code);
export const documentSlug = (id, code) => resolve(DOCUMENT_SLUGS, id, code);
export const platformSlug = (id, code) => resolve(PLATFORM_SLUGS, id, code);

/** Every landing page, as { family, id, slug, locale }. */
export function allPages() {
  const families = [
    ['tool', TOOL_PAGES, toolSlug],
    ['subject', SUBJECT_PAGES, subjectSlug],
    ['document', DOCUMENT_PAGES, documentSlug],
    ['platform', PLATFORM_PAGES, platformSlug],
  ];

  const pages = [];
  for (const locale of LOCALES) {
    for (const [family, ids, slugOf] of families) {
      for (const id of ids) {
        pages.push({ family, id, locale, slug: slugOf(id, locale.code) });
      }
    }
  }
  return pages;
}

/** Path for one page, relative to the site root and without a trailing slash. */
export function pagePath(locale, slug) {
  return locale.dir ? `${locale.dir}/${slug}` : slug;
}

export const PAGES_PER_LOCALE =
  TOOL_PAGES.length + SUBJECT_PAGES.length + DOCUMENT_PAGES.length + PLATFORM_PAGES.length;
